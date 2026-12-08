import { describe, expect, mock, test } from 'bun:test'
import type { App } from 'obsidian'
import { HiddenFoldersAccessPlugin, type NoticeTimers } from './plugin'

const teardownKey = Symbol.for('hidden-folders-papao-mode:pending-teardown')

function createVault(): App['vault'] {
    return { on: mock(() => ({})), getAllLoadedFiles: () => [] } as unknown as App['vault']
}

function createPlugin(vault: App['vault'], teardown = Promise.resolve()) {
    const addSettingTab = mock(() => {})
    const requestSnapshotSave = Object.assign(
        mock(() => {}),
        { cancel: mock(() => {}) }
    )
    const plugin = Object.create(HiddenFoldersAccessPlugin.prototype) as HiddenFoldersAccessPlugin
    Object.assign(plugin, {
        app: {
            vault,
            workspace: { onLayoutReady: mock(() => {}) },
            metadataCache: { on: mock(() => ({})) },
            loadLocalStorage: () => null
        },
        manifest: { id: 'hidden-folders-papao-mode' },
        settings: { enabledFolders: [] },
        indexer: {
            teardown: () => teardown,
            loadMetadataSnapshot: mock(() => {}),
            restoreMetadata: mock(() => {})
        },
        closeIndexNotices: new Set(),
        requestSnapshotSave,
        addSettingTab,
        addCommand: mock(() => {}),
        registerView: mock(() => {}),
        register: mock(() => {}),
        registerEvent: mock(() => {}),
        loadData: () => Promise.resolve(null),
        loadSettings: () => Promise.resolve()
    })
    return { plugin, addSettingTab, requestSnapshotSave }
}

describe('plugin lifecycle', () => {
    test('startup waits for cleanup recorded on the vault, including a replacement cleanup', async () => {
        const vault = createVault()
        const first = Promise.withResolvers<void>()
        createPlugin(vault, first.promise).plugin.onunload()
        const firstCleanup = vault as App['vault'] & { [teardownKey]?: Promise<void> }
        const previous = firstCleanup[teardownKey]
        expect(previous).toBeInstanceOf(Promise)

        const reopened = createPlugin(vault)
        const opening = reopened.plugin.onload()
        await Promise.resolve()
        expect(reopened.addSettingTab).not.toHaveBeenCalled()

        const second = Promise.withResolvers<void>()
        createPlugin(vault, second.promise).plugin.onunload()
        first.resolve()
        await previous
        await Promise.resolve()
        expect(reopened.addSettingTab).not.toHaveBeenCalled()

        second.resolve()
        await opening
        expect(reopened.addSettingTab).toHaveBeenCalledTimes(1)
        expect(firstCleanup[teardownKey]).toBeUndefined()
    })

    test('unload cancels active notice timers and suppresses completion side effects', async () => {
        const clearInterval = mock(() => {})
        const clearTimeout = mock(() => {})
        const setTimeout = mock(() => 2)
        const timers = { setInterval: () => 1, clearInterval, clearTimeout, setTimeout }
        const { plugin, requestSnapshotSave } = createPlugin(createVault())
        const tasks = plugin as unknown as {
            runFolderTask(
                path: string,
                progress: string,
                completed: string,
                operation: () => Promise<void>,
                timers: NoticeTimers
            ): Promise<void>
        }
        await tasks.runFolderTask('.notes', 'Indexing', 'Indexed', () => Promise.resolve(), timers)
        const indexing = Promise.withResolvers<void>()
        const pending = tasks.runFolderTask(
            '.agents',
            'Indexing',
            'Indexed',
            () => indexing.promise,
            timers
        )

        plugin.onunload()
        expect(clearInterval).toHaveBeenCalled()
        expect(clearTimeout).toHaveBeenCalledWith(2)
        expect(requestSnapshotSave.cancel).toHaveBeenCalledTimes(1)
        indexing.resolve()
        await pending
        expect(setTimeout).toHaveBeenCalledTimes(1)
        expect(requestSnapshotSave).toHaveBeenCalledTimes(1)
    })
})
