const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('geneAPI', {
    importFasta: (options) => ipcRenderer.invoke('import:fasta', options),
    importStream: (options) => ipcRenderer.invoke('import:stream', options),
    importBatch: (filePaths, options) => ipcRenderer.invoke('import:batch', filePaths, options),
    cancelImport: () => ipcRenderer.invoke('import:cancel'),

    onImportProgress: (callback) => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on('import:progress', handler);
        return () => ipcRenderer.removeListener('import:progress', handler);
    },

    listSamples: () => ipcRenderer.invoke('sample:list'),
    getSample: (id) => ipcRenderer.invoke('sample:get', id),
    deleteSample: (id) => ipcRenderer.invoke('sample:delete', id),

    setLabel: (sampleId, key, value) => ipcRenderer.invoke('label:set', sampleId, key, value),
    getLabels: (sampleId) => ipcRenderer.invoke('label:get', sampleId),
    deleteLabel: (sampleId, key) => ipcRenderer.invoke('label:delete', sampleId, key),

    getSequenceData: (sampleId) => ipcRenderer.invoke('sequence:get', sampleId),
    getVariants: (sampleId) => ipcRenderer.invoke('variant:get', sampleId),
    getVariantStats: (sampleId) => ipcRenderer.invoke('variant:stats', sampleId),

    reverseComplement: (seq) => ipcRenderer.invoke('decoder:reverseComplement', seq),
    compareSequences: (ref, alt) => ipcRenderer.invoke('decoder:compare', ref, alt),
    decodeFile: (filePath) => ipcRenderer.invoke('decoder:decodeFile', filePath),
    streamDecode: (filePath, options) => ipcRenderer.invoke('decoder:stream', filePath, options),

    onDecoderStreamData: (callback) => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on('decoder:stream:data', handler);
        return () => ipcRenderer.removeListener('decoder:stream:data', handler);
    },
    onDecoderStreamDone: (callback) => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on('decoder:stream:done', handler);
        return () => ipcRenderer.removeListener('decoder:stream:done', handler);
    },
    onDecoderStreamError: (callback) => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on('decoder:stream:error', handler);
        return () => ipcRenderer.removeListener('decoder:stream:error', handler);
    },

    forceGC: () => ipcRenderer.invoke('memory:gc'),
    getMemoryStats: () => ipcRenderer.invoke('memory:stats')
});
